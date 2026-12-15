import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { AppError, sha } from '../shared/storage-utils.mjs';
import { readJsonBody, sendJson } from './http-router.mjs';
import { pageList, today } from '../shared/page-list.mjs';
import { requireValue } from '../materials/sharing/feishu.mjs';
import { guestAgents, guestDuties } from '../workbench/queries/guest-view.mjs';
import { guestReading } from '../workbench/queries/guest-reading.mjs';

function cookies(req) {
  return Object.fromEntries((req.headers.cookie || '').split(/;\s*/).map(part => part.split('=')));
}
function redirect(res, location, cookie) {
  res.writeHead(302, { 'Cache-Control': 'no-store', Location: location, 'Set-Cookie': cookie });
  res.end();
  return true;
}
function equal(a, b) {
  const l = Buffer.from(a || ''),
    r = Buffer.from(b || '');
  return l.length === r.length && l.length > 0 && timingSafeEqual(l, r);
}
const priv = ['share', 'revoke', 'disconnect', 'logout', 'pause', 'resume', 'choices'];
// Never return workspace records, evidence, back links or file URLs to a member.
export function publishedReading(store, ontologyId, offset) {
  const record = store.snapshot.records.find(r => r.kind === 'ontology' && r.id === ontologyId);
  if (!record) return { title: '团队本体', items: [], total: 0 };
  const page = store.workspacePage(ontologyId, 'knowledge', null, '', {
    mode: 'claims',
    claimStatus: 'usable',
    slim: true,
    limit: 50,
    offset,
  });
  const ids = new Set(page.claims.map(r => r.id));
  const plain = value =>
    String(value || '')
      .replace(/!\[[^\]]*\]\([^)]+\)/g, '')
      .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
      .replace(/https?:\/\/[^\s)]+/g, '');
  return {
    title: record.name,
    overview: offset ? '' : plain(record.overview),
    total: page.pagination.total,
    items: page.records
      .filter(r => ids.has(r.id) && r.kind === 'claim')
      .map(r => ({ name: plain(r.name), text: plain(r.text) })),
  };
}

export function workbenchAccess({ config, client, store, repo, revision, assets, internalKey }) {
  const guestAccess = config?.guestAccess === true;
  const salt = randomBytes(32);
  const hmac = value => createHmac('sha256', salt).update(value).digest('base64');
  const streams = new Set();
  const ontology = config?.ontology || 'ops';
  requireValue(/^[\w-]+$/.test(ontology), '团队本体标识无效', 400);
  let router = pageList(today(), ontology),
    day = today(),
    running = false;
  const call = (command, session, input) => client.request('/v1/team', { command, session, input });
  const solo = {
    id: 'local',
    owner: true,
    role: '负责人',
    name: '个人工作台',
    access: true,
    revision: 0,
  };
  function versions() {
    const date = today();
    if (day !== date) {
      day = date;
      router = pageList(day, ontology);
    }
    return revision();
  }
  function ticket(id, instance, view, v) {
    const part =
      id === 'permissions'
        ? [view.revision, v.material]
        : ['reading', 'guide', 'knowledge', 'structure'].includes(id)
          ? v.knowledge
          : ['people', 'orgbooks', 'voices', 'library', 'chat', 'meeting', 'manual'].includes(id)
            ? v.material
            : id === 'projects'
              ? v.projects
              : v.all;
    const stamp = sha(
      JSON.stringify([
        instance,
        id,
        part,
        id === 'home' ? v.homeHour : null,
        assets,
        view.access,
        view.paused,
      ])
    ).slice(0, 32);
    return [stamp, hmac('page/' + stamp)];
  }
  const send = (res, data) => {
    sendJson(res, 200, data);
    return true;
  };
  const eventStamp = (owner, v, change) =>
    sha(JSON.stringify([owner ? v : v.knowledge, change, day]));
  function boot(session, user) {
    const instance = sha(hmac([user.id, session || 'local', assets].join('/')));
    const identity = {
      view: user,
      instance,
      team: !!config,
      csrf: hmac('action/' + instance),
      build: assets,
    };
    if (user.guest)
      return { ...identity, tickets: {}, validFor: Math.max(0, user.expiresAt - Date.now()) };
    const v = versions();
    const items = router.catalog.filter(({ id }) =>
      id === 'permissions'
        ? true
        : id === 'reading'
          ? !user.owner && user.access
          : user.owner && user.access
    );
    const tickets = Object.fromEntries(items.map(({ id }) => [id, ticket(id, instance, user, v)]));
    return {
      ...identity,
      day,
      ontology,
      watch: eventStamp(user.owner, v, user.revision),
      tickets,
    };
  }
  async function update() {
    if (!streams.size || running) return;
    running = true;
    try {
      const v = versions();
      const change = config ? (await call('revision')).revision : 0;
      for (const c of streams) {
        if (c.expires <= Date.now()) {
          c.res.end();
          streams.delete(c);
          continue;
        }
        const next = eventStamp(c.owner, v, change);
        if (next !== c.last) {
          c.res.write('event: versions\ndata: ' + next + '\n\n');
          c.last = next;
        } else if (Date.now() - c.beat > 20000) {
          c.res.write(': live\n\n');
          c.beat = Date.now();
        }
      }
    } catch {
      for (const c of streams) c.res.end();
      streams.clear();
    } finally {
      running = false;
    }
  }
  const timer = setInterval(update, 3000);
  timer.unref();
  async function handle(req, res, url) {
    const path = url.pathname,
      get = req.method === 'GET',
      secure = config?.origin.startsWith('https:');
    const name = 'luli_wb_' + sha(config?.origin || 'private').slice(0, 10);
    const flags = '; HttpOnly; Path=/; SameSite=Lax' + (secure ? '; Secure' : '');
    const values = cookies(req),
      session = values[name] || '';
    if (path === '/api/health' && get && config) return send(res, { ok: true, team: true });
    if (config && get && path === '/team/login') {
      const guest = url.searchParams.get('as') === 'guest';
      requireValue(!guest || guestAccess, '访客访问未开启');
      const start = await call('begin', null, { guest });
      return redirect(res, start.url, name + '_login=' + start.proof + flags + '; Max-Age=300');
    }
    if (config && get && path === '/team/callback') {
      const params = url.searchParams;
      try {
        const state = await call('finish', null, {
          code: params.get('code'),
          state: params.get('state'),
          proof: values[name + '_login'],
        });
        if (session) await call('logout', session).catch(() => {});
        return redirect(res, '/', [
          name + '=' + state.session + flags + '; Max-Age=' + (state.guest ? state.maxAge : 604800),
          name + '_login=' + flags + '; Max-Age=0',
        ]);
      } catch {
        return redirect(res, '/?login=retry', name + '_login=' + flags + '; Max-Age=0');
      }
    }
    const route = path.startsWith('/team/');
    if (route && req.headers.origin && config && req.headers.origin !== config.origin)
      throw new AppError('请求来源不匹配', 403);
    if (
      !route &&
      (!config ||
        (!req.headers.origin &&
          !req.headers['sec-fetch-site'] &&
          equal(req.headers.authorization, 'Bearer ' + internalKey)))
    ) {
      if (!config && get) {
        const spec = router.byPath.get(path + url.search);
        if (spec)
          res.setHeader(
            'X-Page-Stamp',
            ticket(spec.id, sha(hmac('local/local/' + assets)), solo, versions())[0]
          );
      }
      return false;
    }
    requireValue(req.headers['sec-fetch-site'] !== 'cross-site', '请求来源不匹配');
    let user;
    try {
      user = config ? await call('state', session) : solo;
    } catch (e) {
      if (e.status === 401 && get && path === '/team/start')
        return send(res, { team: true, build: assets, login: true, guestAccess });
      throw e;
    }
    if (user.guest) requireValue(guestAccess && user.access && !user.paused && !user.owner);
    if (!route) requireValue(user.owner && user.access);
    const manifest = boot(session, user);
    if (req.headers['x-workbench-instance'])
      requireValue(req.headers['x-workbench-instance'] === manifest.instance, '账号已切换', 401);
    if (get) {
      const spec = router.byPath.get(path + url.search);
      if (spec && manifest.tickets[spec.id])
        res.setHeader('X-Page-Stamp', manifest.tickets[spec.id][0]);
    }
    if (!route) return false;
    if (get && path === '/team/start') return send(res, manifest);
    // A guest may only fetch these projections and sign out, even via a direct request.
    if (user.guest) {
      if (get && path === '/team/guest/ontology')
        return send(res, guestReading(store, ontology, url.searchParams));
      if (get && path === '/team/guest/agents') return send(res, guestAgents(repo));
      if (get && path === '/team/guest/duties')
        return send(
          res,
          await guestDuties(store, client, ontology, url.searchParams.get('bookId') || '')
        );
      requireValue(req.method === 'POST' && path === '/team/logout', '访客只能查看已开放的内容');
    }
    if (get && path === '/team/events') {
      requireValue(url.searchParams.get('instance') === manifest.instance, '账号已变化', 401);
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-store',
        'X-Accel-Buffering': 'no',
      });
      const c = {
        res,
        owner: user.owner,
        beat: Date.now(),
        expires: Date.now() + 30 * 60000,
        last: manifest.watch,
      };
      streams.add(c);
      res.write('event: ready\ndata: ok\n\n');
      if (url.searchParams.get('watch') !== c.last)
        res.write('event: versions\ndata: ' + c.last + '\n\n');
      res.on('close', () => streams.delete(c));
      return true;
    }
    if (get && path === '/team/detail') {
      if (config) return send(res, await call('detail', session));
      const settings = await client.request('/v1/sync-settings');
      return send(res, {
        personal: true,
        policy: { schedule: settings.global, follow: settings.ontologyFollowUp.enabled },
      });
    }
    if (config && get && path === '/team/reading') {
      requireValue(user.access);
      const offset = Math.max(0, Math.trunc(Number(url.searchParams.get('offset')) || 0));
      return send(res, publishedReading(store, ontology, offset));
    }
    const cmd = path.slice('/team/'.length);
    if (config && req.method === 'POST' && priv.includes(cmd)) {
      requireValue(
        req.headers.origin === config.origin &&
          req.headers['content-type']?.startsWith('application/json') &&
          equal(req.headers['x-workbench-csrf'], manifest.csrf),
        '页面已失效，请刷新',
        403
      );
      const input = await readJsonBody(req, 150000);
      const result = await call(cmd, session, input);
      if (cmd === 'logout' || cmd === 'disconnect')
        res.setHeader('Set-Cookie', name + '=' + flags + '; Max-Age=0');
      if (cmd !== 'choices') void update();
      return send(res, result);
    }
    throw new AppError('页面不存在', 404);
  }
  return {
    handle,
    close() {
      clearInterval(timer);
      for (const s of streams) s.res.end();
      streams.clear();
    },
  };
}
