import { TeamSharing } from '../sharing/team.mjs';
import { directoryGraphScopes } from '../../people/organization-graph.mjs';
import http from 'node:http';
import { OrganizationDirectory } from '../../people/organization-directory.mjs';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync, writeFileSync, existsSync, statSync, createReadStream } from 'node:fs';
import { join, resolve } from 'node:path';
import { DataStore } from './data-store.mjs';
import { SourceService } from './source-service.mjs';
import { AppError, sha } from '../../shared/storage-utils.mjs';
import { MaterialLibrary, materialText } from './material-library.mjs';
import { SourceRegistry } from './source-registry.mjs';
import { PeopleStore } from '../../people/people-store.mjs';
import { readChanges } from './catalog-state.mjs';
import { CollectionPipeline } from '../sync/collection-pipeline.mjs';
import { nativeCheckProbe } from '../sync/native-check-probe.mjs';
import { nativeCollector } from '../sync/native-collector.mjs';
import { MaterialCatalog } from '../catalog/material-catalog.mjs';
import { SavedVersionSelection } from '../catalog/saved-version-selection.mjs';
import { catalogAuthority } from '../catalog/catalog-authority.mjs';
import { dataDirectory } from '../../runtime/data-directory.mjs';
import { browserModuleFile } from '../../runtime/browser-modules.mjs';
import { DATA_STATIC_ASSETS } from '../../runtime/static-assets.mjs';
import { createStaticAssetResponder, sendCompressed } from '../../runtime/http-cache.mjs';
import { ContactDirectory } from '../../people/contact-directory.mjs';
import { ChatAvatars } from '../../people/chat-avatars.mjs';
import { checkDocument } from './document-metadata.mjs';
import { refreshMeetingDirectory } from '../../people/meeting-directory.mjs';
import { SourcePreview, readDocumentBinding } from './source-preview.mjs';
import { createMaterialBackup, materialBackups } from '../../runtime/material-backup.mjs';
import { BrowserCaptures } from '../sync/browser-capture.mjs';
import { VoiceProcessing } from '../../people/voice-processing.mjs';
import { MaterialDerivations } from './material-derivations.mjs';
import { MaterialOrganization } from '../organization/material-organization.mjs';
import { MaterialRemovals } from './material-removals.mjs';
import { MaterialConsumer } from './material-consumer.mjs';
import { readHomeMetrics } from './home-metrics.mjs';

import { DataClient } from '../../clients/data-client.mjs';
export { DataClient };
const send = (res, status, value) => {
  const serializing = performance.now(),
    payload = JSON.stringify(value);
  sendCompressed(res.req, res, status, payload, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Server-Timing': `read;dur=${(serializing - res.startedAt).toFixed(1)}, serialize;dur=${(performance.now() - serializing).toFixed(1)}`,
  });
};
async function body(req) {
  req.setEncoding('utf8');
  let data = '';
  for await (const chunk of req) {
    data += chunk;
    if (Buffer.byteLength(data) > 32_000_000) throw new AppError('内容过大', 413);
  }
  try {
    return JSON.parse(data);
  } catch {
    throw new AppError('请求格式无效');
  }
}

/** Can run without a workbench, ontology, project or local model process. */
export async function startDataService({
  root,
  codeRoot = resolve(import.meta.dirname, '../../..'),
  port = 0,
  workbenchUrl = null,
  voiceConfig = null,
  legacyRoot = null,
  automatic = true,
  resumeRestored = false,
  runner,
  sourceTitleReader,
  sourceBindingReader,
  documentChecker,
  checkProbe,
  contactDirectoryOptions = {},
  chatAvatarReader,
  collectionExecutors = {},
  teamConfig = null,
} = {}) {
  root = dataDirectory(root, codeRoot);
  const restoreReviewRequired =
    existsSync(join(root, 'runtime', 'restore-review.json')) && !resumeRestored;
  automatic = automatic && !restoreReviewRequired;
  const store = new DataStore(root);
  try {
    if (legacyRoot) store.importLegacy(legacyRoot);
  } catch (error) {
    store.close();
    throw error;
  }
  const tokenFile = join(root, 'runtime', 'service-token');
  if (!existsSync(tokenFile))
    writeFileSync(tokenFile, randomBytes(32).toString('hex'), { flag: 'wx', mode: 0o600 });
  if (statSync(tokenFile).mode & 0o077) {
    store.close();
    throw Error('资料服务凭证须仅当前用户可读');
  }
  const token = readFileSync(tokenFile, 'utf8').trim();
  const registry = new SourceRegistry(store),
    people = new PeopleStore(store);
  const orgDirectory = new OrganizationDirectory(store, { people, registry });
  const bindingReader =
    sourceBindingReader === undefined
      ? collectionExecutors.local || sourceTitleReader
        ? null
        : readDocumentBinding
      : sourceBindingReader;
  const sourcePreview = new SourcePreview(registry, { sourceTitleReader, bindingReader });
  const library = new MaterialLibrary(store);
  const catalog = new MaterialCatalog(store, { registry, people, library });
  const manifestView = manifest => ({
    ...manifest,
    sources: manifest.sources.map(source => ({
      ...source,
      ...catalog.materialMetadata(source.id, source.snapshotId),
    })),
    versions: manifest.versions.map(version => ({
      ...version,
      ...catalog.materialMetadata(version.sourceId, version.snapshotId),
    })),
  });
  const contacts = new ContactDirectory(codeRoot, {
    cacheDir: join(root, 'runtime', 'avatar-cache', 'contacts'),
    ...contactDirectoryOptions,
  });
  const chatAvatars = new ChatAvatars(codeRoot, {
    store,
    registry,
    reader: chatAvatarReader,
    cacheDir: join(root, 'runtime', 'avatar-cache', 'chats'),
  });
  people.hasAvatarFor = accounts => contacts.hasAvatar(accounts);
  people.resolveAccountSelections = keys => contacts.resolve(keys);
  const sources = new SourceService(store, { codeRoot, runner, materialCatalog: catalog });
  const derivations = new MaterialDerivations(store, { registry });
  catalog.derivations = derivations;
  const selection = new SavedVersionSelection(catalog);
  const consumer = new MaterialConsumer(store, { registry, catalog, people, orgDirectory });
  const voice = new VoiceProcessing(store, {
    people,
    registry,
    codeRoot,
    config: voiceConfig,
    automatic,
  });
  const organization = new MaterialOrganization(store, { registry, catalog, people, voice });
  catalog.organization = organization;
  let browserCaptures;
  const sharing = teamConfig
    ? new TeamSharing({ store, registry, people, config: teamConfig })
    : null;
  if (
    !sharing &&
    store.db
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='wb_access_config'")
      .get()
  ) {
    store.close();
    throw Error('此资料库已启用团队授权，必须提供原有团队设置');
  }
  const pipeline = new CollectionPipeline(store, {
    sharing,
    registry,
    people,
    catalog,
    checkOnline: documentChecker || ((source, options) => checkDocument(codeRoot, source, options)),
    checkProbe: checkProbe || nativeCheckProbe(codeRoot),
    bindingReader,
    rosterSheets: id =>
      orgDirectory
        .books()
        .filter(b => b.sourceId === id && b.sheet)
        .map(b => b.sheet),
    executors: {
      local: nativeCollector(codeRoot, {
        readSnapshot: id => store.readSnapshot(id, { fresh: true }),
        verifyAsset: name => library.verifyAsset(name),
        assetRoot: join(store.rawRoot, 'assets'),
      }),
      manual: async ({ item, signal }) => {
        if (item.captureId) return browserCaptures.collect(item, signal);
        if (item.source.kind !== 'manual' || !item.source.snapshotId)
          throw new AppError('该来源需要通过配置的外部采集器获取', 409);
        return {
          identity: item.source.identity,
          normalized: store.readSnapshot(item.source.snapshotId),
        };
      },
      ...collectionExecutors,
    },
    automatic,
  });
  sharing?.attach(pipeline);
  browserCaptures = new BrowserCaptures(store, {
    registry,
    pipeline,
    verifyOnline: source => checkDocument(codeRoot, source),
    refreshDocument: pipeline.executors.local,
  });
  sources.on('saved', source => people.observe(source.id, source.snapshotId));
  const removals = new MaterialRemovals(store, pipeline);
  catalog.syncIssueReader = () => pipeline.latestIssues();
  const cleanupTimer = setInterval(() => {
    try {
      removals.sweep();
    } catch (error) {
      console.error('删除文件清理待重试', error.name);
    }
  }, 10_000);
  cleanupTimer.unref();
  const workbench = workbenchUrl ? new DataClient({ url: workbenchUrl, root }) : null;
  const browserSession = randomBytes(32).toString('hex');
  const files = DATA_STATIC_ASSETS;
  const sendStaticAsset = createStaticAssetResponder(codeRoot, {
    defaultHeaders: {
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy':
        "default-src 'self'; img-src 'self'; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'",
    },
  });
  const server = http.createServer(async (req, res) => {
    res.req = req;
    res.startedAt = performance.now();
    try {
      const address = server.address(),
        hosts = [`127.0.0.1:${address.port}`, `localhost:${address.port}`];
      if (!hosts.includes(req.headers.host)) throw new AppError('主机地址不匹配', 403);
      const url = new URL(req.url, 'http://127.0.0.1');
      const browserPath = url.pathname.startsWith('/materials/');
      if (teamConfig && browserPath) {
        const provided = Buffer.from(req.headers.authorization || '');
        const secret = Buffer.from('Bearer ' + token);
        if (provided.length !== secret.length || !timingSafeEqual(provided, secret))
          throw new AppError('请通过工作台登录后访问资料', 403);
      }
      if (browserPath) {
        if (
          url.pathname.startsWith('/materials/api/') &&
          (req.headers['sec-fetch-site'] === 'cross-site' ||
            (req.headers.origin && !hosts.some(host => req.headers.origin === 'http://' + host)))
        )
          throw new AppError('只允许在本机资料中心操作', 403);
        const sharedModule = browserModuleFile(url.pathname);
        if (req.method === 'GET' && (sharedModule || Object.hasOwn(files, url.pathname))) {
          const [file, type] = sharedModule
            ? [sharedModule, 'text/javascript']
            : files[url.pathname];
          sendStaticAsset(req, res, sharedModule ? file : join('public', file), type);
          return;
        }
        if (req.method === 'GET' && url.pathname === '/materials/api/session')
          return send(res, 200, { session: browserSession });
        if (req.method === 'GET' && url.pathname === '/materials/api/context')
          return send(res, 200, { workbenchUrl: workbench?.url ?? null });
      }
      if (url.pathname === '/materials' && req.method === 'GET') {
        res.writeHead(302, { Location: '/materials/' });
        res.end();
        return;
      }
      const browserApi = url.pathname.startsWith('/materials/api/');
      if (browserApi && req.method === 'POST' && url.pathname === '/materials/api/org/run') {
        if (req.headers['x-luli-data-session'] !== browserSession)
          throw new AppError('页面已过期，请刷新', 403);
        if (!workbench) throw new AppError('运行人员与组织 Agent 需要连接工作台', 503);
        return send(
          res,
          202,
          await workbench.humanRequest('/v1/org/run', {
            ...(await body(req)),
            dataOrigin: 'http://127.0.0.1:' + address.port,
          })
        );
      }
      if (browserApi && url.pathname === '/materials/api/organization') {
        if (req.method === 'GET') {
          if (workbench) {
            try {
              return send(
                res,
                200,
                await workbench.request('/materials/api/organization' + url.search)
              );
            } catch (error) {
              if (error.status !== 503) throw error;
            }
          }
          return send(res, 200, {
            ...organization.results(Object.fromEntries(url.searchParams)),
            jobs: [],
            canStart: false,
          });
        }
        if (req.method === 'POST') {
          if (req.headers['x-luli-data-session'] !== browserSession)
            throw new AppError('页面会话已更新，请刷新后重试', 403);
          if (!workbench) throw new AppError('启动资料整理需要连接工作台', 503);
          return send(
            res,
            202,
            await workbench.humanRequest('/v1/organization', {
              ...(await body(req)),
              dataOrigin: 'http://127.0.0.1:' + address.port,
            })
          );
        }
      }
      if (browserApi) {
        const allowed = {
          GET: [
            'materials',
            'material',
            'material/asset',
            'source-catalog',
            'source-config',
            'policies',
            'sync-settings',
            'source/schedule',
            'changes',
            'people',
            'person',
            'people/lookup',
            'contacts',
            'people/appearances',
            'people/review',
            'voice-samples',
            'voice-jobs',
            'collection-tasks',
            'collection-task',
            'collection-diagnostic',
            'scope',
            'library',
            'library/material',
          ],
          POST: [
            'library/material',
            'source/preview',
            'source/import',
            'source/config',
            'source/entry-state',
            'source/check',
            'source/manual',
            'source/update',
            'collection/full-check',
            'collection/full-check/repair',
            'source/schedule',
            'sync-settings',
            'policy',
            'material/decision',
            'people/command',
            'voice-jobs',
            'collection-tasks',
            'collection-task/control',
            'collection-task/step2',
            'scope',
            'scope/references',
          ],
        };
        allowed.GET.push('org/directory', 'org/sources');
        allowed.POST.push('org/command');
        allowed.GET.push('people/avatar', 'contacts/avatar', 'chats/avatar', 'material/avatar');
        if (req.method === 'POST' && url.pathname === '/materials/api/removals') {
          if (req.headers['x-luli-data-session'] !== browserSession)
            throw new AppError('页面会话已更新，请刷新后重试', 403);
          if (!workbench) throw new AppError('请连接本体工作台后再查看或删除来源', 503);
          return send(
            res,
            200,
            await workbench.humanRequest('/v1/removals', {
              ...(await body(req)),
              dataOrigin: 'http://127.0.0.1:' + address.port,
            })
          );
        }
        if (!allowed[req.method]?.includes(url.pathname.slice('/materials/api/'.length)))
          throw new AppError('页面接口不存在', 404);
        if (
          !['GET', 'HEAD'].includes(req.method) &&
          req.headers['x-luli-data-session'] !== browserSession
        )
          throw new AppError('页面会话已更新，请刷新后重试', 403);
        url.pathname = url.pathname.replace('/materials/api/', '/v1/');
      } else if (req.headers.origin) throw new AppError('资料服务仅接受本机服务调用', 403);
      if (req.method === 'GET' && url.pathname === '/health')
        return send(res, 200, {
          ok: true,
          service: 'luli-data',
          schemaVersion: 2,
          teamEnabled: Boolean(sharing),
          guestAccess: teamConfig?.guestAccess === true,
          automationEnabled: automatic,
          restoreReviewRequired,
          release: process.env.LULI_RELEASE_SHA || null,
          busy: Boolean(pipeline.work.size || voice.running),
        });
      const supplied = Buffer.from(String(req.headers.authorization || '')),
        expected = Buffer.from('Bearer ' + token);
      if (
        !browserApi &&
        (supplied.length !== expected.length || !timingSafeEqual(supplied, expected))
      )
        throw new AppError('资料服务身份无效', 403);
      if (!browserApi && req.method === 'POST' && url.pathname === '/v1/team' && sharing)
        return send(res, 200, await sharing.handle(await body(req)));
      const params = Object.fromEntries(url.searchParams);
      if (req.method === 'GET' && url.pathname === '/v1/org/directory')
        return send(res, 200, orgDirectory.view(params));
      if (req.method === 'GET' && url.pathname === '/v1/org/sources')
        return send(res, 200, {
          items: store
            .sources()
            .filter(
              s =>
                s.snapshotId &&
                registry.inScope(s.id) &&
                registry.state(s.id, s.snapshotId).effective === 'active'
            )
            .map(({ id, title, kind }) => ({ id, title, kind })),
        });
      if (req.method === 'POST' && url.pathname === '/v1/org/command')
        return send(
          res,
          200,
          orgDirectory.command(await body(req), { actor: browserApi ? 'human' : 'agent' })
        );
      if (!browserApi && req.method === 'POST' && url.pathname === '/v1/org/prepare')
        return send(res, 200, orgDirectory.prepare(await body(req)));
      if (!browserApi && req.method === 'POST' && url.pathname === '/v1/org/finish')
        return send(res, 200, orgDirectory.finish(await body(req)));
      if (!browserApi && req.method === 'POST' && url.pathname === '/v1/org/lead')
        return send(res, 200, orgDirectory.submitLead(await body(req)));
      if (!browserApi && req.method === 'POST' && url.pathname === '/v1/org/graph')
        return send(res, 200, { scopes: directoryGraphScopes(orgDirectory, await body(req)) });
      if (!browserApi && req.method === 'POST' && url.pathname === '/v1/org/context')
        return send(res, 200, { books: orgDirectory.context(await body(req)) });
      if (!browserApi && req.method === 'POST' && url.pathname === '/v1/org/options')
        return send(res, 200, orgDirectory.dutyOptions(await body(req)));
      if (!browserApi && url.pathname === '/v1/org/follow' && ['GET', 'POST'].includes(req.method))
        return send(res, 200, {
          bookIds: orgDirectory.due(req.method === 'POST' ? await body(req) : {}),
        });
      if (!browserApi && req.method === 'GET' && url.pathname === '/v1/organization')
        return send(res, 200, organization.results(params));
      if (!browserApi && req.method === 'POST') {
        if (url.pathname === '/v1/organization/read')
          return send(res, 200, organization.read(await body(req)));
        if (url.pathname === '/v1/organization/save')
          return send(res, 200, organization.save(await body(req)));
        if (url.pathname === '/v1/organization/voice')
          return send(res, 200, await organization.compare(await body(req)));
      }
      if (!browserApi && req.method === 'POST' && url.pathname.startsWith('/v1/source-removals/')) {
        const input = await body(req),
          action = url.pathname.slice('/v1/source-removals/'.length);
        if (action === 'preview') return send(res, 200, removals.preview(input.sourceIds));
        if (action === 'apply') return send(res, 200, removals.apply(input));
        if (action === 'finish') return send(res, 200, removals.finish(input));
        if (action === 'restore') return send(res, 200, removals.restore(input));
      }
      if (req.method === 'GET' && url.pathname === '/v1/library')
        return send(res, 200, catalog.list(params));
      if (!browserApi && req.method === 'GET' && url.pathname === '/v1/catalog/authority')
        return send(res, 200, catalogAuthority(store, registry));
      if (!browserApi && req.method === 'POST' && url.pathname === '/v1/library/search')
        return send(res, 200, catalog.list(await body(req)));
      if (!browserApi && req.method === 'POST' && url.pathname === '/v1/library/selection')
        return send(res, 200, selection.page(await body(req)));
      if (['GET', 'POST'].includes(req.method) && url.pathname === '/v1/library/material') {
        const input = req.method === 'POST' ? await body(req) : params;
        const detail = catalog.detail({
          ...(browserApi && { usage: 'all' }),
          ...input,
          readback: false,
        });
        if (browserApi && workbench && input.history === '1' && detail.source.kind !== 'chat') {
          const query = new URLSearchParams({
            id: input.id,
            usage: input.usage || 'all',
            history: '1',
            limit: '1',
          });
          if (input.snapshotId) query.set('snapshotId', input.snapshotId);
          const connected = await workbench
            .request('/materials/api/library/material?' + query)
            .catch(() => null);
          const counts = new Map(
            (connected?.versions || []).map(version => [version.recordId, version.referenceCount])
          );
          detail.versions = detail.versions.map(version => ({
            ...version,
            referenceCount: counts.get(version.recordId) ?? null,
          }));
        }
        if (input.blockId && (!input.section || input.section === 'body')) {
          const block = detail.items.find(item => item.blockId === input.blockId);
          if (block) detail.originalText = materialText(block);
        }
        return send(res, 200, detail);
      }
      if (req.method === 'GET' && url.pathname === '/v1/scope')
        return send(res, 200, { scope: registry.activeScope() });
      if (req.method === 'GET' && url.pathname === '/v1/scope/references')
        return send(res, 200, registry.referenceScope());
      if (req.method === 'POST' && url.pathname === '/v1/scope/references') {
        const result = await registry.confirmReferenceScope(await body(req), {
          actor: browserApi ? 'human' : 'agent',
          checkOnline: pipeline.checkOnline,
        });
        return send(res, 200, result);
      }
      if (req.method === 'GET' && url.pathname === '/v1/backups')
        return send(res, 200, { items: materialBackups(store) });
      if (req.method === 'POST' && url.pathname === '/v1/backups')
        return send(res, 201, await createMaterialBackup(store));
      if (req.method === 'POST' && url.pathname === '/v1/scope')
        return send(res, 200, registry.activateScope(await body(req)));
      if (req.method === 'GET' && url.pathname === '/v1/source-catalog')
        return send(res, 200, registry.list(params));
      if (req.method === 'GET' && url.pathname === '/v1/source-config') {
        const detail = registry.detail(params.id);
        if (params.history === '1') {
          const runs = pipeline.tasksMentioningSource(detail.source.id).flatMap(task => {
            const items = task.items.filter(item => item.sourceId === detail.source.id);
            if (!items.length) return [];
            const item =
              items.find(item =>
                ['failed', 'partial', 'blocked', 'interrupted'].includes(item.state)
              ) ||
              items.find(item => ['queued', 'running', 'waiting'].includes(item.state)) ||
              items.find(item => item.state === 'saved') ||
              items[0];
            return [
              {
                id: task.id,
                at:
                  task.completedAt ||
                  item.completedAt ||
                  item.finishedAt ||
                  task.updatedAt ||
                  task.createdAt,
                runType: task.runType,
                ...(item.outcome && { outcome: item.outcome, reason: item.reason }),
                state: item.state,
                ...(item.readback && { readback: { status: item.readback.status } }),
                error: item.error || null,
              },
            ];
          });
          detail.updates = [...registry.onlineChecks(detail.source.id), ...runs].sort((a, b) =>
            String(b.at).localeCompare(String(a.at))
          );
          if (browserApi && workbench && detail.versions.length && detail.source.kind !== 'chat') {
            const query = new URLSearchParams({ id: detail.source.id, history: '1' });
            const connected = await workbench
              .request('/materials/api/source-config?' + query)
              .catch(() => null);
            const counts = new Map(
              (connected?.versions || []).map(row => [row.snapshotId, row.referenceCount])
            );
            detail.versions = detail.versions.map(row => ({
              ...row,
              referenceCount: counts.get(row.snapshotId) ?? null,
            }));
          }
        }
        return send(res, 200, detail);
      }
      if (req.method === 'POST' && url.pathname === '/v1/source/check') {
        const input = await body(req),
          source = store.getSource(input.id);
        if (!source || !registry.inScope(source.id)) throw new AppError('来源不在当前范围', 404);
        if (source.kind === 'meeting')
          return send(res, 200, await refreshMeetingDirectory(codeRoot, store, registry, source));
        return send(
          res,
          200,
          registry.recordMetadata(source.id, await checkDocument(codeRoot, source))
        );
      }
      if (req.method === 'POST' && url.pathname === '/v1/source/browser-capture') {
        if (browserApi) throw new AppError('页面原文采集须由已授权的采集器提交', 403);
        return send(res, 202, await browserCaptures.create(await body(req)));
      }
      if (req.method === 'GET' && url.pathname === '/v1/policies')
        return send(res, 200, { items: registry.policies() });
      if (req.method === 'GET' && url.pathname === '/v1/home/metrics')
        return send(res, 200, readHomeMetrics(params, { store, registry }));
      if (url.pathname === '/v1/sync-settings') {
        if (req.method === 'GET') return send(res, 200, registry.syncSettings());
        if (req.method === 'POST') return send(res, 200, registry.setSyncSettings(await body(req)));
      }
      if (url.pathname === '/v1/source/schedule' && ['GET', 'POST'].includes(req.method)) {
        const input = req.method === 'POST' ? await body(req) : params;
        if (!store.getSource(input.id) || !registry.inScope(input.id))
          throw new AppError('来源不在当前范围', 404);
        if (req.method === 'POST') {
          if (input.updatePlan === undefined) throw new AppError('请提供单来源更新计划');
          registry.setSource({
            id: input.id,
            version: input.version,
            updatePlan: input.updatePlan,
          });
        }
        const { version, updatePlan } = registry.settings(input.id);
        return send(res, 200, {
          sourceId: store.resolveId(input.id),
          version,
          updatePlan: updatePlan || { inherit: true },
          effectivePlan: registry.effectiveSchedule(input.id),
        });
      }
      if (req.method === 'POST' && url.pathname === '/v1/source/update')
        return send(res, 202, pipeline.update(await body(req)));
      if (req.method === 'POST' && url.pathname === '/v1/collection/full-check')
        return send(res, 202, pipeline.fullCheck(await body(req)));
      if (req.method === 'POST' && url.pathname === '/v1/collection/full-check/repair') {
        const result = pipeline.repairCheck(await body(req));
        return send(res, result.status === 'queued' ? 202 : 200, result);
      }
      if (req.method === 'GET' && url.pathname === '/v1/changes') {
        const result = readChanges(store.db, params);
        result.items = result.items.map(change =>
          /^(material|source)\./.test(change.kind) || change.kind === 'meeting.participants'
            ? { ...catalog.materialMetadata(change.objectId, change.snapshotId), ...change }
            : change
        );
        return send(res, 200, result);
      }
      if (req.method === 'POST' && url.pathname === '/v1/consumer/manifest')
        return send(res, 200, manifestView(consumer.freeze(await body(req))));
      if (req.method === 'GET' && url.pathname === '/v1/consumer/manifest')
        return send(res, 200, manifestView(consumer.get(params.id)));
      if (req.method === 'GET' && url.pathname === '/v1/consumer/snapshot')
        return send(res, 200, consumer.snapshot(params));
      if (req.method === 'GET' && url.pathname === '/v1/consumer/citation')
        return send(res, 200, consumer.citation(params));
      if (req.method === 'POST' && url.pathname === '/v1/consumer/people')
        return send(res, 200, consumer.resolvePeople(await body(req)));
      if (req.method === 'POST' && url.pathname === '/v1/source/preview')
        return send(res, 200, { items: await sourcePreview.preview((await body(req)).items) });
      if (req.method === 'POST' && url.pathname === '/v1/source/import') {
        const input = await body(req);
        const result = await pipeline.confirmImport(input, items =>
          sourcePreview.observations(items)
        );
        return send(res, 202, result);
      }
      if (req.method === 'POST' && url.pathname === '/v1/source/manual') {
        const input = { ...(await body(req)), submittedBy: browserApi ? 'human' : 'agent' },
          result = registry.registerManual(input, sources);
        const task = pipeline.create({
          requestId: 'manual-' + sha(input.requestId).slice(0, 48),
          sourceIds: [result.source.id],
          reason: '人工材料导入',
          createdBy: 'manual',
        });
        return send(res, 202, { ...result, task });
      }
      if (req.method === 'GET' && url.pathname === '/v1/collection-tasks')
        return send(res, 200, pipeline.list(params));
      if (req.method === 'GET' && url.pathname === '/v1/collection-diagnostic')
        return send(res, 200, pipeline.diagnostic(params.code));
      if (req.method === 'GET' && url.pathname === '/v1/collection-task')
        return send(res, 200, pipeline.detail(params.id, params));
      if (req.method === 'POST' && url.pathname === '/v1/collection-tasks')
        return send(res, 202, pipeline.create(await body(req)));
      if (req.method === 'POST' && url.pathname === '/v1/collection-task/step2')
        return send(res, 200, pipeline.controlStep2(await body(req)));
      if (req.method === 'POST' && url.pathname === '/v1/collection-task/control')
        return send(res, 202, pipeline.control(await body(req)));
      if (req.method === 'POST' && url.pathname === '/v1/source/entry-state') {
        if (!browserApi) throw new AppError('请从资料详情调整入口', 403);
        return send(res, 200, registry.setEntryEnabled(await body(req)));
      }
      if (req.method === 'POST' && url.pathname === '/v1/source/config')
        return send(
          res,
          200,
          registry.setSource(await body(req), { actor: browserApi ? 'human' : 'agent' })
        );
      if (req.method === 'POST' && url.pathname === '/v1/policy')
        return send(res, 200, registry.setPolicy(await body(req)));
      if (req.method === 'POST' && url.pathname === '/v1/material/decision')
        return send(
          res,
          200,
          registry.decide(await body(req), { actor: browserApi ? 'human' : 'agent' })
        );
      if (req.method === 'POST' && url.pathname === '/v1/material/summary') {
        if (browserApi) throw new AppError('资料整理当前由受控整理任务提交', 403);
        return send(res, 200, derivations.saveSummary(await body(req), { actor: 'agent' }));
      }
      if (req.method === 'GET' && url.pathname === '/v1/people')
        return send(res, 200, people.list(params));
      if (
        req.method === 'GET' &&
        [
          '/v1/people/avatar',
          '/v1/contacts/avatar',
          '/v1/chats/avatar',
          '/v1/material/avatar',
        ].includes(url.pathname)
      ) {
        try {
          const file =
            url.pathname === '/v1/material/avatar'
              ? await contacts.avatar(catalog.appearanceAccount(params), {
                  size: params.size || 'small',
                })
              : url.pathname === '/v1/chats/avatar'
                ? await chatAvatars.avatar(params.id, { size: params.size || 'small' })
                : await contacts.avatar(
                    url.pathname === '/v1/people/avatar'
                      ? people.resolve(params.id).accounts
                      : contacts.resolve([params.selectionId]),
                    { size: params.size || 'small' }
                  );
          res.writeHead(200, {
            'Content-Type': file.mime,
            'Content-Length': file.bytes.length,
            'Cache-Control': 'public, max-age=86400',
            'X-Content-Type-Options': 'nosniff',
            'Cross-Origin-Resource-Policy': 'same-origin',
          });
          res.end(file.bytes);
          return;
        } catch (error) {
          if (error?.status === 404) {
            const payload = JSON.stringify({ error: error.message || '未找到头像' });
            res.writeHead(404, {
              'Content-Type': 'application/json; charset=utf-8',
              'Content-Length': Buffer.byteLength(payload),
              'Cache-Control': 'public, max-age=3600',
              'X-Content-Type-Options': 'nosniff',
            });
            res.end(payload);
            return;
          }
          throw error;
        }
      }
      if (req.method === 'GET' && url.pathname === '/v1/person')
        return send(res, 200, people.detail(params.id));
      if (req.method === 'GET' && url.pathname === '/v1/people/lookup')
        return send(res, 200, { person: people.lookup(params) });
      if (req.method === 'GET' && url.pathname === '/v1/people/appearances')
        return send(res, 200, people.appearances(params));
      if (req.method === 'GET' && url.pathname === '/v1/voice-samples')
        return send(res, 200, { ...people.sampleList(params), engine: voice.status() });
      if (req.method === 'GET' && url.pathname === '/v1/voice-jobs')
        return send(res, 200, voice.list(params));
      if (req.method === 'POST' && url.pathname === '/v1/voice-jobs')
        return send(res, 202, voice.enqueue((await body(req)).sourceId));
      if (req.method === 'GET' && url.pathname === '/v1/people/review')
        return send(res, 200, people.review(params));
      if (req.method === 'GET' && url.pathname === '/v1/contacts') {
        const result = await contacts.search(params.q);
        return send(res, 200, {
          ...result,
          items: result.items.map(item => ({ ...item, boundPerson: people.lookup(item.account) })),
        });
      }
      if (req.method === 'POST' && url.pathname === '/v1/people/command')
        return send(
          res,
          200,
          people.command(await body(req), { actor: browserApi ? 'human' : 'agent' })
        );
      if (req.method === 'GET' && url.pathname === '/v1/materials')
        return send(res, 200, {
          ...catalog.list({ limit: 20, ...params }),
          usageMode: params.usage || 'active',
        });
      if (req.method === 'GET' && url.pathname === '/v1/material')
        return send(res, 200, catalog.detail({ limit: 20, ...params }));
      if (req.method === 'GET' && url.pathname === '/v1/material/asset') {
        const file = library.assetInfo(params);
        let start = 0,
          end = file.size - 1,
          status = 200;
        const headers = {
          'Content-Type': file.mime,
          'Cache-Control': 'private, max-age=31536000, immutable',
          'X-Content-Type-Options': 'nosniff',
          'Accept-Ranges': 'bytes',
          ...(file.mime === 'application/octet-stream'
            ? {
                'Content-Disposition':
                  "attachment; filename*=UTF-8''" +
                  encodeURIComponent(file.name).replaceAll("'", '%27'),
              }
            : {}),
        };
        if (req.headers.range) {
          const match = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range);
          if (!match || (!match[1] && !match[2])) {
            res.writeHead(416, { 'Content-Range': 'bytes */' + file.size });
            res.end();
            return;
          }
          if (!match[1]) start = Math.max(0, file.size - Number(match[2]));
          else {
            start = Number(match[1]);
            if (match[2]) end = Math.min(end, Number(match[2]));
          }
          if (
            !Number.isSafeInteger(start) ||
            !Number.isSafeInteger(end) ||
            start > end ||
            start >= file.size
          ) {
            res.writeHead(416, { 'Content-Range': 'bytes */' + file.size });
            res.end();
            return;
          }
          status = 206;
          headers['Content-Range'] = `bytes ${start}-${end}/${file.size}`;
        }
        headers['Content-Length'] = Math.max(0, end - start + 1);
        res.writeHead(status, headers);
        if (!file.size) {
          res.end();
          return;
        }
        const stream = createReadStream(file.path, { start, end });
        stream.on('error', () => res.destroy());
        res.on('close', () => stream.destroy());
        stream.pipe(res);
        return;
      }
      if (req.method === 'GET' && url.pathname === '/v1/sources') {
        const all = store.sources(),
          offset = Math.max(0, Number(url.searchParams.get('offset')) || 0),
          limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit')) || 100));
        return send(res, 200, {
          items: all.slice(offset, offset + limit),
          total: all.length,
          nextOffset: offset + limit < all.length ? offset + limit : null,
        });
      }
      if (req.method === 'GET' && url.pathname === '/v1/source') {
        const source = store.getSource(url.searchParams.get('id'));
        if (!source) throw new AppError('来源不存在', 404);
        return send(res, 200, { source, versions: store.versions(source.id) });
      }
      if (req.method === 'GET' && url.pathname === '/v1/snapshot') {
        const source = store.getSource(url.searchParams.get('source')),
          id = url.searchParams.get('id');
        if (!source || !store.versions(source.id).some(v => v.snapshotId === id))
          throw new AppError('来源版本不匹配', 404);
        const snapshot = store.readSnapshot(id);
        if (!source || !store.sameSource(snapshot.source?.id, source.id))
          throw new AppError('来源版本不匹配', 404);
        return send(res, 200, snapshot);
      }
      if (req.method === 'GET' && url.pathname === '/v1/jobs') return send(res, 200, store.jobs());
      if (req.method === 'POST' && url.pathname === '/v1/sources')
        return send(res, 201, sources.register(await body(req)));
      if (req.method === 'POST' && url.pathname === '/v1/sources/refresh') {
        const data = await body(req),
          job = sources.start(data.id, { supplement: !!data.supplement });
        if (data.wait) return send(res, 200, await job.done);
        return send(res, 202, { jobId: job.jobId, sourceId: job.sourceId });
      }
      throw new AppError('接口不存在', 404);
    } catch (error) {
      send(res, error.status || 500, {
        error: error.status ? error.message : '资料服务操作未完成',
      });
    }
  });
  server.keepAliveTimeout = 120_000;
  server.headersTimeout = 125_000;
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  return {
    store,
    sources,
    library,
    catalog,
    selection,
    registry,
    people,
    orgDirectory,
    pipeline,
    voice,
    server,
    port: server.address().port,
    async close() {
      clearInterval(cleanupTimer);
      await new Promise(resolve => server.close(resolve));
      await voice.close();
      await pipeline.close();
      await sources.close();
      store.close();
    },
  };
}
