import { createWorkbenchShell } from './workbench-shell.mjs';
import { resolveWorkbenchRoute, canonicalWorkbenchHash, routeHash } from './workbench-route.mjs';
import { closeTransientOverlays } from './ui.mjs';
import { hasWarmCache } from './workspace-cache.mjs';

import { start, permitted, attachAccount } from '../access/start.mjs';
const access = await start();

let owner = '',
  currentHash = '',
  currentHistory = null,
  epoch = 0,
  activeController = null;
const controllers = {};
const pendingControllers = new Map();
let workbenchHostPromise = null;
let catalogHostPromise = null;

const sectionOwner = module => module;
function defaultHref(module, section) {
  if (module === 'permissions') return '#module=permissions&view=permissions&tab=reading';
  if (module === 'home') return routeHash({ module: 'home', view: 'home' });
  if (module === 'agents') return routeHash({ module: 'agents', view: 'agents' });
  if (module === 'projects')
    return section === 'projects'
      ? routeHash({ module: 'projects', view: 'projects' })
      : routeHash({ module: 'projects', view: 'projects', id: section });
  return routeHash({ module, view: section || module });
}

const shell =
  access &&
  createWorkbenchShell(document.getElementById('app'), {
    ...(access.view.owner && access.view.access
      ? {}
      : {
          modules: access.view.access
            ? [{ id: 'permissions', name: '团队本体', icon: 'shapes', sections: [] }]
            : [],
        }),
    hrefFor(module, section) {
      return controllers[sectionOwner(module)]?.href(section) || defaultHref(module, section);
    },
    onNavigate(module, section) {
      const target =
        controllers[sectionOwner(module)]?.href(section) || defaultHref(module, section);
      navigate(target, { focus: true });
    },
    onExpandModule(moduleId) {
      if (moduleId === 'projects') {
        ensureController('projects')
          .then(controller => controller.refreshMenu?.())
          .catch(() => {});
      }
    },
  });

const noteRoute = () => {
  currentHash = location.hash;
  currentHistory = history.state;
};

function ensureWorkbenchHost() {
  if (!workbenchHostPromise) {
    workbenchHostPromise = import('../ontology/workbench.mjs')
      .then(({ createWorkbench }) => {
        const host = createWorkbench({
          app: shell.ontology,
          modal: document.getElementById('modal'),
          shell,
          navigate,
          isActive: () => owner === 'ontology' || owner === 'agents',
          onRoute: noteRoute,
        });
        controllers.ontology = host;
        return host;
      })
      .catch(error => {
        workbenchHostPromise = null;
        throw error;
      });
  }
  return workbenchHostPromise;
}

function ensureCatalogHost() {
  if (!catalogHostPromise) {
    catalogHostPromise = import('../materials/catalog-ui.mjs')
      .then(({ createCatalog }) =>
        createCatalog({
          app: shell.catalog,
          shell,
          isActive: () => owner === 'materials' || owner === 'people',
          onRoute: noteRoute,
          integrated: true,
          navigate,
          onExtract: async options => (await ensureWorkbenchHost()).openExtraction(options),
        })
      )
      .catch(error => {
        catalogHostPromise = null;
        throw error;
      });
  }
  return catalogHostPromise;
}

function ensureController(targetOwner) {
  if (controllers[targetOwner]) return Promise.resolve(controllers[targetOwner]);
  if (pendingControllers.has(targetOwner)) return pendingControllers.get(targetOwner);
  const promise = (async () => {
    if (targetOwner === 'permissions') {
      const { createPermissions } = await import('../access/permissions.mjs');
      controllers.permissions = createPermissions(shell);
      return controllers.permissions;
    }
    if (targetOwner === 'home') {
      const { createHome } = await import('../home/home-workspace.mjs');
      controllers.home = createHome({
        app: shell.home,
        shell,
        navigate,
        isActive: () => owner === 'home',
      });
      return controllers.home;
    }
    if (targetOwner === 'ontology') {
      return ensureWorkbenchHost();
    }
    if (targetOwner === 'agents') {
      const [workbenchHost, { createAgents }] = await Promise.all([
        ensureWorkbenchHost(),
        import('../agents/agents-ui.mjs'),
      ]);
      controllers.agents = createAgents({ workbench: workbenchHost });
      return controllers.agents;
    }
    if (targetOwner === 'materials') {
      const [catalogHost, { createMaterials }] = await Promise.all([
        ensureCatalogHost(),
        import('../materials/materials-ui.mjs'),
      ]);
      controllers.materials = createMaterials({ catalog: catalogHost });
      return controllers.materials;
    }
    if (targetOwner === 'people') {
      const [catalogHost, { createPeople }] = await Promise.all([
        ensureCatalogHost(),
        import('../people/people-ui.mjs'),
      ]);
      controllers.people = createPeople({ catalog: catalogHost });
      return controllers.people;
    }
    if (targetOwner === 'projects') {
      const { createProjects } = await import('../projects/project-workspace.mjs');
      controllers.projects = createProjects({
        app: shell.projects,
        shell,
        navigate,
        isActive: () => owner === 'projects',
      });
      return controllers.projects;
    }
    throw new Error(`未知模块：${targetOwner}`);
  })().finally(() => {
    pendingControllers.delete(targetOwner);
  });
  pendingControllers.set(targetOwner, promise);
  return promise;
}

function isRouteWarm(targetOwner, next, prevOwner) {
  const existing = controllers[targetOwner];
  if (!existing) return false;
  if (existing.hasWarmData?.(next) || existing.hasWarmCache?.(next)) return true;
  const slot = shell[targetOwner];
  const page = slot?.querySelector('[data-project-page], [data-home-page]') || slot;
  const hasRenderedDom = Boolean(
    page && page.childElementCount > 0 && !page.querySelector('[aria-busy="true"]')
  );
  if (prevOwner === targetOwner && hasRenderedDom) return true;
  if (hasWarmCache(`${next.module}:${next.view}`)) return true;
  if (next.module === 'ontology') {
    const ont = next.ontology || 'ops';
    const section =
      next.view === 'guide'
        ? 'guide'
        : next.view === 'graph'
          ? 'graph'
          : next.view === 'structure'
            ? 'structure'
            : 'knowledge';
    if (hasWarmCache(`${ont}/${section}`)) return true;
  }
  return Boolean(hasRenderedDom && hasWarmCache(`${next.module}:`));
}

history.scrollRestoration = 'manual';
function savePosition() {
  if (!currentHash) return;
  try {
    sessionStorage.setItem('luli:shell:scroll:' + currentHash, String(scrollY));
  } catch {}
}
function position(hash) {
  try {
    const value = sessionStorage.getItem('luli:shell:scroll:' + hash);
    return value === null ? null : Number(value) || 0;
  } catch {
    return null;
  }
}
function navigate(hash, { focus = false, historyState = {}, scroll } = {}) {
  if (hash === location.hash) return;
  savePosition();
  controllers[owner]?.capture?.();
  history.pushState(historyState, '', hash);
  if (scroll !== undefined)
    try {
      sessionStorage.setItem(
        'luli:shell:scroll:' + canonicalWorkbenchHash(resolveWorkbenchRoute(hash)),
        String(scroll)
      );
    } catch {}
  transition({ focus });
}
async function transition({ focus = false, force = false } = {}) {
  if (!access) return;
  const next = resolveWorkbenchRoute(permitted(location.hash), {
    legacyCatalog: location.pathname.startsWith('/materials'),
  });
  const hash = canonicalWorkbenchHash(next);
  if (!force && currentHash === hash && owner) return;
  if (controllers[owner]?.beforeLeave && !controllers[owner].beforeLeave()) {
    history.replaceState(currentHistory || {}, '', currentHash);
    return;
  }
  savePosition();
  controllers[owner]?.capture?.();
  if (location.pathname !== '/' || location.hash !== hash)
    history.replaceState(history.state || {}, '', '/' + hash);
  const version = ++epoch;
  const prevOwner = owner;
  // Close all open modals, drawers, ontology menus, and popovers on every route transition.
  closeTransientOverlays();
  if (prevOwner === 'materials' || prevOwner === 'people') controllers[prevOwner]?.closeDialog?.();
  if (prevOwner && prevOwner !== next.owner) {
    activeController?.abort();
    activeController = null;
    controllers[prevOwner]?.deactivate?.();
  }
  if (!activeController || prevOwner !== next.owner) activeController = new AbortController();
  owner = next.owner;
  noteRoute();
  shell.show(owner);
  shell.update({ ...next, section: next.navSection });
  if (!isRouteWarm(owner, next, prevOwner)) shell.loading(owner, next);
  try {
    const controller = await ensureController(owner);
    if (version !== epoch) return;
    await controller.activate({ signal: activeController.signal });
    if (version !== epoch) return;
    if (!controller.hasLocation?.())
      window.scrollTo(0, position(hash) ?? controller.scroll?.() ?? 0);
    if (focus) {
      const heading = shell[owner].querySelector('h1');
      if (heading) {
        heading.tabIndex = -1;
        heading.focus({ preventScroll: true });
      }
    }
  } catch (error) {
    if (version === epoch) shell.failure(owner, error.message);
  }
}
document.addEventListener('click', event => {
  if (event.target.closest('[data-action="shell-retry"]')) transition({ force: true });
  const link = event.target.closest('[data-workbench-return]');
  if (link && !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey) {
    try {
      const saved = JSON.parse(
        sessionStorage.getItem('luli:catalog-return:' + link.dataset.workbenchReturn)
      );
      if (saved?.hash?.startsWith('#')) {
        event.preventDefault();
        navigate(saved.hash, {
          historyState: saved.historyState || {},
          scroll: saved.scrollY || 0,
        });
      }
    } catch {}
  }
});
window.addEventListener('popstate', () => transition());
window.addEventListener('hashchange', () => transition());
let scrollTimer;
window.addEventListener(
  'scroll',
  () => {
    clearTimeout(scrollTimer);
    scrollTimer = setTimeout(savePosition, 120);
  },
  { passive: true }
);
window.addEventListener('beforeunload', savePosition);

// Old evidence links retain their stored origin and scroll without a second app.
const returnKey = new URLSearchParams(location.search).get('materialReturn');
if (returnKey) {
  try {
    const saved = JSON.parse(sessionStorage.getItem('luli:catalog-return:' + returnKey));
    if (saved?.hash?.startsWith('#')) {
      history.replaceState(saved.historyState || {}, '', '/' + saved.hash);
      sessionStorage.setItem(
        'luli:shell:scroll:' + canonicalWorkbenchHash(resolveWorkbenchRoute(saved.hash)),
        String(saved.scrollY || 0)
      );
    }
  } catch {}
}
if (access)
  attachAccount(shell, changes => {
    if (
      owner === 'permissions' &&
      changes.some(id => ['permissions', 'reading'].includes(id)) &&
      !document.querySelector('dialog[open]')
    )
      transition({ force: true });
  });
transition();
