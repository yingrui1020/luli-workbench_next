import { createWorkbenchShell } from './workbench-shell.mjs';
import { resolveWorkbenchRoute, canonicalWorkbenchHash } from './workbench-route.mjs';
import { createHome } from '../home/home-workspace.mjs';
import { createWorkbench } from '../ontology/workbench.mjs';
import { createProjects } from '../projects/project-workspace.mjs';
import { createCatalog } from '../materials/catalog-ui.mjs';
import { createMaterials } from '../materials/materials-ui.mjs';
import { createPeople } from '../people/people-ui.mjs';
import { createAgents } from '../agents/agents-ui.mjs';

let owner = '',
  currentHash = '',
  currentHistory = null,
  epoch = 0,
  activeController = null;
const controllers = {};
const sectionOwner = module => module;
const shell = createWorkbenchShell(document.getElementById('app'), {
  hrefFor(module, section) {
    return controllers[sectionOwner(module)]?.href(section) || '#';
  },
  onNavigate(module, section) {
    navigate(controllers[sectionOwner(module)].href(section), { focus: true });
  },
});
const noteRoute = () => {
  currentHash = location.hash;
  currentHistory = history.state;
};
const workbenchHost = createWorkbench({
  app: shell.ontology,
  modal: document.getElementById('modal'),
  shell,
  navigate,
  isActive: () => owner === 'ontology' || owner === 'agents',
  onRoute: noteRoute,
});
const catalogHost = createCatalog({
  app: shell.catalog,
  shell,
  isActive: () => owner === 'materials' || owner === 'people',
  onRoute: noteRoute,
  integrated: true,
  navigate,
  onExtract: options => workbenchHost.openExtraction(options),
});
controllers.home = createHome({
  app: shell.home,
  shell,
  navigate,
  isActive: () => owner === 'home',
});
controllers.ontology = workbenchHost;
controllers.agents = createAgents({ workbench: workbenchHost });
controllers.materials = createMaterials({ catalog: catalogHost });
controllers.people = createPeople({ catalog: catalogHost });

controllers.projects = createProjects({
  app: shell.projects,
  shell,
  navigate,
  isActive: () => owner === 'projects',
});
if (resolveWorkbenchRoute(location.hash).owner !== 'projects')
  requestAnimationFrame(() => controllers.projects.refreshMenu().catch(() => {}));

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
  controllers[owner]?.capture();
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
  const next = resolveWorkbenchRoute(location.hash, {
    legacyCatalog: location.pathname.startsWith('/materials'),
  });
  const hash = canonicalWorkbenchHash(next);
  if (!force && currentHash === hash && owner) return;
  if (controllers[owner]?.beforeLeave && !controllers[owner].beforeLeave()) {
    history.replaceState(currentHistory || {}, '', currentHash);
    return;
  }
  savePosition();
  controllers[owner]?.capture();
  if (location.pathname !== '/' || location.hash !== hash)
    history.replaceState(history.state || {}, '', '/' + hash);
  const version = ++epoch;
  if (owner && owner !== next.owner) {
    activeController?.abort();
    activeController = null;
    controllers[owner].deactivate();
  }
  if (owner === 'materials' || owner === 'people') controllers[owner].closeDialog();
  if (!activeController || owner !== next.owner) activeController = new AbortController();
  owner = next.owner;
  noteRoute();
  shell.show(owner);
  shell.update({ ...next, section: next.navSection });
  shell.loading(owner, next);
  try {
    await controllers[owner].activate({ signal: activeController.signal });
    if (version !== epoch) return;
    if (!controllers[owner].hasLocation?.())
      window.scrollTo(0, position(hash) ?? controllers[owner].scroll?.() ?? 0);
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
transition();
