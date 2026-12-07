import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import { sha, canonical, AppError } from '../shared/storage-utils.mjs';
import { hashFile } from '../materials/sync/collection-assets.mjs';
import { transcriptIdentity } from './people-store.mjs';
import { recordChange } from '../materials/store/catalog-state.mjs';

const now = () => new Date().toISOString();
const cosine = (a, b) => {
  if (
    !Array.isArray(a) ||
    a.length !== b?.length ||
    a.some(x => !Number.isFinite(x)) ||
    b.some(x => !Number.isFinite(x))
  )
    return null;
  const length = Math.hypot(...a) * Math.hypot(...b);
  return length ? a.reduce((v, x, i) => v + x * b[i], 0) / length : null;
};
const knownModels = new Set([
  'bf1a75b9930474cf3389ef415e6e5d38ca96fea4a3a00f7e301d080a58ee2239',
  'f682b514c05d947ee3fa91cd6ec6c5c7543479a128373fa29b1faedccd21fd11',
]);

export function runVoiceWorker(codeRoot, config, clips, { signal } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(config.pythonPath, [join(codeRoot, 'scripts/collectors/voice_worker.py')], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let output = '',
      error = null;
    const stop = () => child.kill('SIGTERM'),
      timer = setTimeout(
        () => {
          error = new AppError('本次语音处理超时，原录音保留，可继续处理', 409);
          stop();
        },
        15 * 60 * 1000
      );
    signal?.addEventListener('abort', stop, { once: true });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      output += chunk;
      if (output.length > 24 * 1024 * 1024) {
        error = Error('语音处理结果过大');
        stop();
      }
    });
    child.stderr.resume();
    child.stdin.on('error', () => {});
    child.on('error', err => {
      error = err;
    });
    child.on('close', code => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
      if (error) return reject(error);
      if (signal?.aborted) return reject(Error('语音处理已中断'));
      try {
        const result = JSON.parse(output);
        if (code || result.ok !== true) throw Error(result.error || '语音处理失败');
        resolve(result.result);
      } catch (err) {
        reject(err);
      }
    });
    child.stdin.end(
      JSON.stringify({
        action: 'embed',
        config: { modelPath: config.modelPath, modelSha256: config.modelSha256 },
        clips,
      })
    );
  });
}

/** Versioned derived results; neither model changes nor ontology rebuilds touch originals. */
export class VoiceProcessing {
  constructor(
    store,
    {
      people,
      registry,
      codeRoot,
      config = null,
      worker = runVoiceWorker,
      modelVerifier = (path, hash) => hashFile(path) === hash,
      automatic = true,
    } = {}
  ) {
    this.store = store;
    this.db = store.db;
    this.people = people;
    this.registry = registry;
    this.codeRoot = codeRoot;
    this.config = config;
    this.worker = worker;
    this.closed = false;
    this.validatedAssets = new Set();
    try {
      this.modelVerified = !!config && modelVerifier(config.modelPath, config.modelSha256);
    } catch {
      this.modelVerified = false;
    }
    this.db.exec(
      'CREATE TABLE IF NOT EXISTS voice_features(key TEXT PRIMARY KEY,payload TEXT NOT NULL);CREATE TABLE IF NOT EXISTS voice_processing_jobs(id TEXT PRIMARY KEY,payload TEXT NOT NULL);'
    );
    for (const row of this.db.prepare('SELECT id,payload FROM voice_processing_jobs').all()) {
      const job = JSON.parse(row.payload);
      if (job.state === 'running')
        this.save({ ...job, state: 'queued', reason: '服务重启，复用已提取特征继续处理' });
    }
    people.voiceStatus = () => this.status();
    people.allowAutoBinding = binding =>
      this.status().ready && binding.profileHash === this.profileHash();
    if (this.modelVerified && Number.isFinite(this.config?.stabilityScore)) {
      const quality = this.db.prepare(
        "SELECT json_extract(payload,'$.quality.usable') AS usable,json_extract(payload,'$.quality.consistency') AS consistency FROM voice_features WHERE key=?"
      );
      people.sampleQuality = clip => {
        const feature = quality.get(this.featureKey(clip));
        return (
          !!feature?.usable &&
          feature.consistency != null &&
          feature.consistency >= this.config.stabilityScore
        );
      };
    }
    if (automatic) {
      this.timer = setInterval(() => this.tick().catch(() => {}), 15000);
      this.timer.unref();
      queueMicrotask(() => this.tick().catch(() => {}));
    }
  }
  samples() {
    const result = [];
    let offset = 0;
    do {
      const page = this.people.sampleList({ status: 'active', limit: 100, offset });
      result.push(...page.items);
      offset = page.nextOffset;
    } while (offset !== null);
    return result;
  }
  profileHash() {
    return sha(
      canonical(
        this.samples()
          .map(sample => ({
            id: sample.id,
            version: sample.version,
            personId: this.people.resolve(sample.personId).id,
            asset: sample.asset,
            start: sample.startMs,
            end: sample.endMs,
          }))
          .sort((a, b) => a.id.localeCompare(b.id))
      )
    );
  }
  status() {
    const c = this.config;
    if (!c) return { ready: false, state: 'model_not_configured', message: '尚未配置本地声纹模型' };
    if (
      !knownModels.has(c.modelSha256) ||
      !this.modelVerified ||
      !existsSync(c.modelPath) ||
      !existsSync(c.pythonPath)
    )
      return {
        ready: false,
        state: 'model_unavailable',
        message: '本地模型或运行环境不可用，或模型文件校验不一致',
      };
    const v = c.validation;
    if (v?.deferredByUser === true)
      return {
        ready: false,
        state: 'validation_deferred',
        message: '声纹效果测试已暂缓；自动识别未启用，已确认的人员与录音样本继续保留',
      };
    if (
      v?.crossMeetingSamePersonConfirmed !== true ||
      v?.differentPersonConfirmed !== true ||
      v?.acceptedByHuman !== true ||
      !v?.reportHash ||
      !Number.isFinite(c.acceptScore) ||
      c.acceptScore <= 0 ||
      c.acceptScore >= 1 ||
      !Number.isFinite(c.margin) ||
      c.margin <= 0 ||
      !Number.isFinite(c.stabilityScore) ||
      c.stabilityScore <= 0 ||
      c.stabilityScore >= 1
    )
      return {
        ready: false,
        state: 'awaiting_validation',
        message: '模型已接入，等待跨会议同人、不同人效果验收',
      };
    if (!c.enabled) return { ready: false, state: 'disabled', message: '自动识别未启用' };
    return {
      ready: true,
      state: 'enabled',
      modelSha256: c.modelSha256,
      message: '后续会议自动匹配已确认人员；不确定的发言进入核对',
    };
  }
  featureKey(clip) {
    return sha(
      canonical([
        'embedding-with-consistency-v1',
        this.config.modelSha256,
        clip.asset,
        clip.startMs,
        clip.endMs,
      ])
    );
  }
  async compareReferences(target, references) {
    if (!references.length) return { available: false, reason: '本场候选人缺少可用的参考录音' };
    if (
      !this.modelVerified ||
      !knownModels.has(this.config?.modelSha256) ||
      !existsSync(this.config.pythonPath)
    )
      return { available: false, reason: '本地声纹模型暂不可用' };
    const clips = [target, ...references].map(clip => ({
      ...clip,
      path: join(this.store.rawRoot, 'assets', clip.asset),
    }));
    const features = await this.features(clips);
    const usable = feature =>
      feature?.quality?.usable &&
      Array.isArray(feature.vector) &&
      (!Number.isFinite(this.config.stabilityScore) ||
        (feature.quality.consistency != null &&
          feature.quality.consistency >= this.config.stabilityScore));
    const sample = features.get(target.key);
    if (!usable(sample)) return { available: false, reason: '这段发言的有效语音不足或有混声' };
    const matches = references.flatMap(reference => {
      const feature = features.get(reference.key),
        similarity = usable(feature) ? cosine(sample.vector, feature.vector) : null;
      return similarity == null
        ? []
        : [
            {
              candidate: reference.candidate,
              basis: reference.basis,
              similarity: Number(similarity.toFixed(3)),
            },
          ];
    });
    return matches.length
      ? { available: true, matches }
      : { available: false, reason: '参考录音的音质不足以比对' };
  }
  async features(clips, signal) {
    const items = new Map(),
      missing = [];
    for (const clip of clips) {
      const key = this.featureKey(clip),
        cached = this.db.prepare('SELECT payload FROM voice_features WHERE key=?').get(key);
      if (cached) items.set(clip.key, JSON.parse(cached.payload));
      else missing.push({ ...clip, cacheKey: key });
    }
    for (let offset = 0; offset < missing.length; offset += 100) {
      const batch = missing.slice(offset, offset + 100);
      for (const clip of batch)
        if (!this.validatedAssets.has(clip.asset)) {
          if (hashFile(clip.path) !== clip.asset.slice(0, 64))
            throw new AppError('录音文件校验失败', 500);
          this.validatedAssets.add(clip.asset);
        }
      const result = await this.worker(this.codeRoot, this.config, batch, { signal });
      if (result.modelSha256 !== this.config.modelSha256 || result.items.length !== batch.length)
        throw Error('语音模型结果与本次请求不一致');
      for (const clip of batch) {
        const item = result.items.find(item => item.key === clip.key);
        if (!item) throw Error('声纹特征结果缺少对应片段');
        const value = {
          ...item,
          modelSha256: result.modelSha256,
          asset: clip.asset,
          startMs: clip.startMs,
          endMs: clip.endMs,
          createdAt: now(),
        };
        this.db
          .prepare('INSERT OR REPLACE INTO voice_features VALUES(?,?)')
          .run(clip.cacheKey, JSON.stringify(value));
        items.set(clip.key, value);
      }
    }
    return items;
  }
  save(job) {
    job = { ...job, updatedAt: now() };
    this.db
      .prepare(
        'INSERT INTO voice_processing_jobs VALUES(?,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload'
      )
      .run(job.id, JSON.stringify(job));
    return job;
  }
  list({ sourceId, offset = 0, limit = 50 } = {}) {
    const items = this.db
      .prepare('SELECT payload FROM voice_processing_jobs ORDER BY rowid DESC')
      .all()
      .map(row => JSON.parse(row.payload))
      .filter(job => !sourceId || job.sourceId === sourceId);
    offset = Math.max(0, Number(offset) || 0);
    limit = Math.min(100, Math.max(1, Number(limit) || 50));
    return {
      items: items.slice(offset, offset + limit),
      total: items.length,
      nextOffset: offset + limit < items.length ? offset + limit : null,
      offset,
      engine: this.status(),
    };
  }
  enqueue(sourceId) {
    const source = this.store.getSource(sourceId);
    if (!source?.snapshotId || source.kind !== 'meeting' || !this.registry.inScope(source.id))
      throw new AppError('会议不在当前资料范围', 404);
    const snapshot = this.store.readSnapshot(source.snapshotId),
      recording = snapshot.media?.find(item => item.asset && item.type === 'recording');
    if (!recording) return { state: 'waiting', reason: '等待原始录音' };
    if (snapshot.source?.transcriptOrigin?.timeline !== 'recording_elapsed')
      return {
        state: 'waiting',
        reason: '逐字稿时间尚未与原录音对齐，保留平台文字，等待核对时间轴',
      };
    if (!this.status().ready) return { state: 'waiting', reason: this.status().message };
    const profileHash = this.profileHash(),
      id =
        'voice-' +
        sha(
          canonical([
            source.id,
            transcriptIdentity(snapshot),
            recording.asset,
            this.config.modelSha256,
            profileHash,
          ])
        );
    const prior = this.db.prepare('SELECT payload FROM voice_processing_jobs WHERE id=?').get(id);
    if (prior) return JSON.parse(prior.payload);
    return this.save({
      id,
      sourceId: source.id,
      snapshotId: source.snapshotId,
      asset: recording.asset,
      transcriptHash: transcriptIdentity(snapshot),
      modelSha256: this.config.modelSha256,
      profileHash,
      state: 'queued',
      createdAt: now(),
    });
  }
  async tick() {
    if (this.closed || this.running) return this.running;
    this.running = this.perform().finally(() => {
      this.running = null;
    });
    return this.running;
  }
  async perform() {
    if (!this.status().ready || !this.samples().length) return;
    for (const source of this.store
      .sources()
      .filter(source => source.kind === 'meeting' && this.registry.inScope(source.id)))
      this.enqueue(source.id);
    for (const row of this.db
      .prepare('SELECT payload FROM voice_processing_jobs ORDER BY rowid')
      .all()) {
      let job = JSON.parse(row.payload);
      if (job.state !== 'queued' || this.closed) continue;
      this.controller = new AbortController();
      job = this.save({ ...job, state: 'running' });
      try {
        await this.process(job, this.controller.signal);
      } catch (error) {
        this.save({
          ...job,
          state: this.closed ? 'queued' : 'failed',
          reason: String(error.message).slice(0, 500),
        });
      }
    }
  }
  async process(job, signal) {
    if (
      job.profileHash !== this.profileHash() ||
      job.modelSha256 !== this.config.modelSha256 ||
      !this.status().ready
    )
      return this.save({
        ...job,
        state: 'superseded',
        reason: '注册样本或模型已变化，将创建新的处理记录',
      });
    const snapshot = this.store.readSnapshot(job.snapshotId),
      samples = this.samples(),
      assetPath = asset => join(this.store.rawRoot, 'assets', asset);
    const enrolled = await this.features(
      samples.map(sample => ({
        key: sample.id,
        path: assetPath(sample.asset),
        asset: sample.asset,
        startMs: sample.startMs,
        endMs: sample.endMs,
      })),
      signal
    );
    const turns = (snapshot.blocks || [])
      .filter(
        block =>
          block.type === 'transcript' &&
          Number.isFinite(block.startMs) &&
          Number.isFinite(block.endMs) &&
          block.endMs - block.startMs >= 6000
      )
      .map(block => ({ ...block, endMs: Math.min(block.endMs, block.startMs + 16000) }));
    if (turns.length > 2000) throw Error('单场发言超过处理容量，请分批处理');
    const features = await this.features(
        turns.map(turn => ({
          key: turn.id,
          path: assetPath(job.asset),
          asset: job.asset,
          startMs: turn.startMs,
          endMs: turn.endMs,
        })),
        signal
      ),
      results = [];
    for (const turn of turns) {
      const feature = features.get(turn.id);
      if (
        !feature?.vector ||
        !feature.quality?.usable ||
        feature.quality.consistency == null ||
        feature.quality.consistency < this.config.stabilityScore
      ) {
        results.push({
          blockId: turn.id,
          state: 'review',
          reason: '有效语音不足、片段前后特征不一致或音质不适合识别',
        });
        continue;
      }
      const candidates = new Map();
      for (const sample of samples) {
        const value = enrolled.get(sample.id),
          score = cosine(feature.vector, value?.vector);
        if (
          score === null ||
          !value?.quality?.usable ||
          value.quality.consistency == null ||
          value.quality.consistency < this.config.stabilityScore
        )
          continue;
        const personId = this.people.resolve(sample.personId).id;
        if (!candidates.has(personId) || candidates.get(personId).score < score)
          candidates.set(personId, { personId, score, sampleId: sample.id });
      }
      const sorted = [...candidates.values()].sort((a, b) => b.score - a.score),
        best = sorted[0],
        second = sorted[1];
      if (
        !best ||
        best.score < this.config.acceptScore ||
        (second && best.score - second.score < this.config.margin)
      ) {
        results.push({
          blockId: turn.id,
          state: 'review',
          reason:
            !best || best.score < this.config.acceptScore
              ? '未匹配到可靠的已登记人员'
              : '候选人员得分接近',
          candidates: sorted.slice(0, 3),
        });
        continue;
      }
      // Recheck the mutable profile after inference and before associating a person.
      if (job.profileHash !== this.profileHash() || !this.status().ready)
        throw Error('处理期间样本状态已变化，请重新处理');
      const binding = this.people.autoBind({
        sourceId: job.sourceId,
        snapshotId: job.snapshotId,
        segmentId: turn.id,
        personId: best.personId,
        profileHash: job.profileHash,
        modelSha256: job.modelSha256,
        processingId: job.id,
        score: best.score,
        sampleId: best.sampleId,
      });
      results.push({ blockId: turn.id, state: binding ? 'matched' : 'human_confirmed', ...best });
    }
    const result = this.save({
      ...job,
      state: 'completed',
      completedAt: now(),
      results,
      matched: results.filter(x => x.state === 'matched').length,
      review: results.filter(x => x.state === 'review').length,
    });
    recordChange(this.db, 'voice.processed', job.sourceId, { processingId: job.id });
    return result;
  }
  async close() {
    this.closed = true;
    clearInterval(this.timer);
    this.controller?.abort();
    await this.running;
  }
}
