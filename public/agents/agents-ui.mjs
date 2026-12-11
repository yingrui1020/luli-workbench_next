export function createAgents({ workbench }) {
  return {
    href(section) {
      return workbench.href(section || 'agents');
    },
    capture() {
      return workbench.capture();
    },
    beforeLeave() {
      return workbench.beforeLeave?.() ?? true;
    },
    hasLocation() {
      return workbench.hasLocation?.() ?? false;
    },
    hasWarmCache() {
      return workbench.hasWarmCache?.() ?? false;
    },
    scroll() {
      return workbench.scroll?.() ?? 0;
    },
    activate(context) {
      return workbench.activate(context);
    },
    deactivate() {
      return workbench.deactivate();
    },
  };
}
