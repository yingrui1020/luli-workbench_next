// The standalone data service uses the same shell, without ontology-only tools.
import * as ui from './ui.mjs';
import { createWorkbenchShell } from './workbench-shell.mjs';
import {
  workbenchModules,
  resolveWorkbenchRoute,
  canonicalWorkbenchHash,
} from './workbench-route.mjs';
import { createCatalog } from '../materials/catalog-ui.mjs';
import { createMaterials } from '../materials/materials-ui.mjs';
import { createPeople } from '../people/people-ui.mjs';
let currentOwner = 'materials',
  currentHash = '',
  navigation = 0;
const root = document.getElementById('materials-app');
const modal = document.createElement('dialog');
modal.id = 'catalog-modal';
modal.setAttribute('aria-labelledby', 'catalog-dialog-title');
document.body.append(modal);
const controllers = {};
const shell = createWorkbenchShell(root, {
  modules: workbenchModules.filter(module => ['materials', 'people'].includes(module.id)),
  hrefFor: (module, section) => controllers[module]?.href(section) || '#',
  onNavigate: (module, section) => {
    location.hash = controllers[module].href(section);
  },
});
const catalogHost = createCatalog({
  app: shell.catalog,
  shell,
  isActive: () => true,
  onRoute: () => {},
});
controllers.materials = createMaterials({ catalog: catalogHost });
controllers.people = createPeople({ catalog: catalogHost });
async function show() {
  const route = resolveWorkbenchRoute(location.hash, { legacyCatalog: true });
  if (!['materials', 'people'].includes(route.module)) {
    route.module = 'materials';
    route.view = 'library';
    route.navSection = 'library';
    route.owner = 'materials';
  }
  const hash = canonicalWorkbenchHash(route);
  if (currentHash && hash !== currentHash && !controllers[currentOwner].beforeLeave()) {
    history.replaceState(history.state || {}, '', currentHash);
    return;
  }
  const version = ++navigation;
  currentOwner = route.module;
  currentHash = hash;
  history.replaceState(history.state || {}, '', hash);
  controllers[currentOwner].closeDialog();
  ui.closeTransientOverlays?.();
  shell.show(currentOwner);
  shell.update({ ...route, section: route.navSection });
  if (!controllers[currentOwner].hasWarmCache?.(route)) {
    shell.loading(currentOwner, route);
  }
  await controllers[currentOwner].activate();
  if (version === navigation && !controllers[currentOwner].hasLocation())
    scrollTo(0, controllers[currentOwner].scroll());
}
window.addEventListener('hashchange', show);
show();
