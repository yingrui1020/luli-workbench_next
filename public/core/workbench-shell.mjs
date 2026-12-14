import { escape as e, icon, button as b, isComposingKey } from './ui.mjs';
import { workbenchModules } from './workbench-route.mjs';
import { installImageViewer } from './image-viewer.mjs';

// The outer frame is created once. Business modules only render their own slot.
export function createWorkbenchShell(
  root,
  { modules = workbenchModules, hrefFor, onNavigate, onExpandModule } = {}
) {
  if (modules === workbenchModules) modules = modules.map(module => ({ ...module }));
  installImageViewer(root.ownerDocument);
  const expanded = Object.fromEntries(modules.map(module => [module.id, false]));
  const SITE_TITLE = '陆离工作台';
  let active = {},
    menuOpen = false;
  function resolvePageTitle(next = {}, fallbackLabel = '') {
    if (next.title) return String(next.title).trim();
    const group = modules.find(item => item.id === next.module);
    const sectionKey = next.section || next.navSection || next.view;
    const sectionLabel = group?.sections.find(([id]) => id === sectionKey)?.[1];
    const viewLabels = {
      material: '资料详情',
      collection: '采集详情',
      person: '人员档案',
      graph: '知识关系',
      organization: '业务知识',
    };
    return sectionLabel || viewLabels[next.view] || fallbackLabel || group?.name || '';
  }
  function syncDocumentTitle(next, fallbackLabel = '') {
    const doc = root?.ownerDocument || (typeof document !== 'undefined' ? document : null);
    if (!doc) return;
    const pageTitle = resolvePageTitle(next, fallbackLabel);
    doc.title = pageTitle && pageTitle !== SITE_TITLE ? `${pageTitle} · ${SITE_TITLE}` : SITE_TITLE;
  }
  root.innerHTML = `<a class="skip-link" href="#main-content">跳到内容</a><div class="app-shell workbench-shell"><button class="navigation-scrim" data-shell-menu="close" tabindex="-1" aria-hidden="true"></button><aside class="sidebar" id="workbench-sidebar" aria-label="工作台导航"><div class="sidebar-brand"><span class="brand-mark" aria-hidden="true">陆</span><b>陆离工作台</b><button class="sidebar-close icon-only" data-shell-menu="close" aria-label="关闭导航">${icon('close')}</button></div><nav class="sidebar-tabs" id="workbench-navigation" aria-label="主导航"></nav><div class="sidebar-bottom"><div class="sidebar-profile"><span class="avatar" aria-hidden="true">陆</span><span>个人工作台</span></div></div></aside><div class="main-shell"><header class="topbar"><div class="breadcrumb"><button class="menu-toggle icon-only" id="workbench-menu-toggle" data-shell-menu="open" aria-label="展开导航" aria-expanded="false" aria-controls="workbench-sidebar">${icon('menu')}</button><div class="shell-context" id="workbench-context"></div></div></header><main id="main-content" tabindex="-1"><div id="permissions-module" hidden></div><div class="home-workspace" id="home-module" hidden></div><div id="ontology-module" hidden></div><div class="project-workspace" id="projects-module" hidden></div><div class="catalog-main materials-app" id="catalog-module" hidden></div></main></div></div>`;
  const nav = root.querySelector('#workbench-navigation'),
    context = root.querySelector('#workbench-context'),
    frame = root.querySelector('.app-shell');
  function renderNavigation() {
    const focus = document.activeElement?.id;
    nav.innerHTML = modules
      .map(module => {
        const current = active.module === module.id;
        if (!module.sections.length)
          return `<div class="shell-nav-group"><a class="nav-item nav-module-leaf${current ? ' is-current active' : ''}" data-shell-module="${module.id}" href="${e(hrefFor(module.id, module.id))}" ${current ? 'aria-current="page"' : ''}>${icon(module.icon)}<span>${module.name}</span></a></div>`;
        return `<div class="shell-nav-group"><button class="nav-item nav-module-toggle ${current ? 'is-current' : ''}" id="${module.id}-navigation-toggle" data-shell-toggle="${module.id}" aria-label="${module.name}" aria-expanded="${expanded[module.id]}" aria-controls="${module.id}-nav">${icon(module.icon)}<span>${module.name}</span>${icon('down')}</button><div class="shell-subnav" id="${module.id}-nav" ${expanded[module.id] ? '' : 'hidden'}>${module.sections.map(([section, label]) => `<a class="nav-item nav-child ${current && active.section === section ? 'active' : ''}" id="${module.id === 'ontology' ? 'primary-' : 'primary-' + module.id + '-'}${e(section)}" data-shell-module="${module.id}" data-shell-section="${e(section)}" href="${e(hrefFor(module.id, section))}" ${current && active.section === section ? 'aria-current="page"' : ''}>${e(label)}${module.id === 'agents' && section === 'agents' && active.pending ? `<span class="badge" aria-label="${active.pending} 条待确认">${active.pending}</span>` : ''}</a>`).join('')}</div></div>`;
      })
      .join('');
    if (focus && nav.contains(document.getElementById(focus)))
      document.getElementById(focus).focus({ preventScroll: true });
  }
  function setMenu(open) {
    menuOpen = open;
    frame.classList.toggle('navigation-open', open);
    root.querySelector('.sidebar').classList.toggle('is-open', open);
    document.body.classList.toggle('nav-open', open);
    root.querySelector('#workbench-menu-toggle').setAttribute('aria-expanded', String(open));
    if (open) nav.querySelector('button,a')?.focus();
    else root.querySelector('#workbench-menu-toggle').focus({ preventScroll: true });
  }
  root.addEventListener('click', event => {
    if (event.target.closest('.skip-link')) {
      event.preventDefault();
      root.querySelector('#main-content').focus();
      return;
    }
    const toggle = event.target.closest('[data-shell-toggle]'),
      link = event.target.closest('[data-shell-module]'),
      menu = event.target.closest('[data-shell-menu]');
    if (toggle) {
      const id = toggle.dataset.shellToggle;
      expanded[id] = !expanded[id];
      if (expanded[id]) onExpandModule?.(id);
      renderNavigation();
      return;
    }
    if (menu) {
      setMenu(menu.dataset.shellMenu === 'open');
      return;
    }
    if (
      link &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.shiftKey &&
      !event.altKey &&
      event.button === 0
    ) {
      event.preventDefault();
      for (const key of Object.keys(expanded)) expanded[key] = key === link.dataset.shellModule;
      renderNavigation();
      onNavigate(link.dataset.shellModule, link.dataset.shellSection || link.dataset.shellModule);
      if (menuOpen) setMenu(false);
    }
  });
  const escapeHandlers = [];
  function pushEscapeHandler(handler, { signal } = {}) {
    escapeHandlers.push(handler);
    const remove = () => {
      const idx = escapeHandlers.lastIndexOf(handler);
      if (idx >= 0) escapeHandlers.splice(idx, 1);
    };
    if (signal) signal.addEventListener('abort', remove, { once: true });
    return remove;
  }
  document.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || isComposingKey(event)) return;
    for (let i = escapeHandlers.length - 1; i >= 0; i--) {
      if (escapeHandlers[i](event) === true) return;
    }
    if (menuOpen) {
      event.preventDefault();
      setMenu(false);
    }
  });
  return {
    pushEscapeHandler,
    setSections(id, sections) {
      const group = modules.find(module => module.id === id);
      if (group && JSON.stringify(group.sections) !== JSON.stringify(sections)) {
        group.sections = sections;
        renderNavigation();
        if (active.module === id) syncDocumentTitle(active);
      }
    },
    setTitle(title) {
      syncDocumentTitle({ ...active, title });
    },
    permissions: root.querySelector('#permissions-module'),
    home: root.querySelector('#home-module'),
    projects: root.querySelector('#projects-module'),
    ontology: root.querySelector('#ontology-module'),
    agents: root.querySelector('#ontology-module'),
    catalog: root.querySelector('#catalog-module'),
    materials: root.querySelector('#catalog-module'),
    people: root.querySelector('#catalog-module'),
    update(next, markup) {
      if (
        next.module &&
        (next.module !== active.module || (next.section && next.section !== active.section))
      )
        for (const key of Object.keys(expanded)) expanded[key] = key === next.module;
      active = { ...active, ...next };
      if (markup !== undefined) context.innerHTML = markup;
      syncDocumentTitle(active);
      renderNavigation();
    },
    show(owner) {
      const permissions = root.querySelector('#permissions-module');
      if (permissions) permissions.hidden = owner !== 'permissions';
      const slot =
        owner === 'permissions'
          ? 'permissions'
          : owner === 'home'
            ? 'home'
            : owner === 'projects'
              ? 'projects'
              : ['catalog', 'materials', 'people'].includes(owner)
                ? 'catalog'
                : 'ontology';
      root.querySelector('#home-module').hidden = slot !== 'home';
      root.querySelector('#projects-module').hidden = slot !== 'projects';
      root.querySelector('#ontology-module').hidden = slot !== 'ontology';
      root.querySelector('#catalog-module').hidden = slot !== 'catalog';
      if (slot !== 'ontology') frame.classList.remove('knowledge-expanded');
    },
    loading(owner, route) {
      const group = modules.find(item => item.id === route.module);
      const label =
        group?.sections.find(([id]) => id === (route.navSection || route.view))?.[1] ||
        group?.name ||
        '工作台';
      const page =
        this[owner].querySelector('[data-project-page], [data-home-page]') || this[owner];
      page.innerHTML =
        '<header class="workspace-heading"><section class="page-head"><h1>' +
        e(label) +
        '</h1></section></header><div class="workspace-body" role="status" aria-busy="true">正在读取…</div>';
      context.textContent = [group?.name, label].filter(Boolean).join(' / ');
      syncDocumentTitle(route, label);
    },
    expandWorkspace(value) {
      frame.classList.toggle('knowledge-expanded', value);
    },
    failure(owner, message) {
      const page =
        this[owner].querySelector('[data-project-page], [data-home-page]') || this[owner];
      page.innerHTML = `<section class="workspace"><h1>页面暂时无法读取</h1><p class="form-error" role="alert">${e(message)}</p>${b('重试', 'shell-retry')}</section>`;
    },
  };
}
