import { createCatalog } from '../materials/catalog-ui.mjs';

export function createPeople({ catalog, ...options }) {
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
