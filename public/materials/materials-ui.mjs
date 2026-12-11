import { createCatalog } from './catalog-ui.mjs';

export function createMaterials({ catalog, ...options }) {
  const host = catalog || createCatalog(options);
  return {
    host,
    href(section) {
      return host.href(section);
    },
    capture() {
      return host.capture();
    },
    beforeLeave() {
      return host.beforeLeave();
    },
    closeDialog() {
      return host.closeDialog();
    },
    hasLocation() {
      return host.hasLocation();
    },
    hasWarmCache(route) {
      return host.hasWarmCache?.(route) || false;
    },
    scroll() {
      return host.scroll();
    },
    activate(context) {
      return host.activate(context);
    },
    deactivate() {
      return host.deactivate();
    },
  };
}
